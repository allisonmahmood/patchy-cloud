import * as Notion from "./notion/Operations.js";
import * as NotionSource from "./notion/Source.js";
import { assert, it } from "@effect/vitest";
import { Cryptography, NodeCryptography } from "@patchy/core";
import { Binding, Runtime } from "@patchy/runtime/core";
import { CURRENT_RELEASE, WIRE_VERSION } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import * as Testing from "@patchy/sql/testing";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as Access from "./Access.js";
import * as Call from "./Call.js";
import * as ConnectionStore from "./ConnectionStore.js";
import * as ConnectionStoreDev from "./ConnectionStoreDev.js";
import * as CredentialKeys from "./CredentialKeys.js";
import type { Target } from "./definition.js";
import * as Attio from "./attio/Operations.js";
import * as AttioSource from "./attio/Source.js";
import * as PostHog from "./posthog/Operations.js";
import * as PostHogSource from "./posthog/Source.js";
import * as Github from "./github/Operations.js";
import * as GithubSource from "./github/Source.js";
import * as GithubAccess from "./github/Access.js";

let sends = 0;
const services = Layer.mergeAll(
  NotionSource.layer,
  AttioSource.layer,
  PostHogSource.layer,
  GithubAccess.layer.pipe(Layer.provideMerge(GithubSource.layer))
).pipe(
  Layer.provideMerge(
    CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 6).toString("base64")}`))
  ),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(NodeCryptography.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() =>
        Effect.sync(() => {
          sends++;
        }).pipe(Effect.andThen(Effect.die("No provider request may leave admission")))
      )
    )
  )
);
const fields = {
  id: "conn_admission",
  companyId: "cmp_admission",
  handle: "admission",
  description: "Admission test",
  mode: "company",
  status: "connected",
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: "usr_admission"
} as const;
type Requirements =
  | NotionSource.Source
  | AttioSource.Source
  | PostHogSource.Source
  | GithubSource.Source
  | GithubAccess.Access
  | Cryptography.Cryptography;
interface Case {
  readonly name: string;
  readonly connection: ConnectionStore.Connection;
  readonly changed: ConnectionStore.Connection;
  readonly run: (
    target: Target<Runtime.AccessDenied | Access.OwnerCannotUse>
  ) => Effect.Effect<unknown, Runtime.RuntimeError, Requirements | ConnectionStore.ConnectionStore>;
  readonly slot: Effect.Effect<
    (effect: Effect.Effect<void>) => Effect.Effect<void, Runtime.RuntimeError>,
    never,
    Requirements
  >;
  readonly published: Effect.Effect<
    unknown,
    Runtime.RuntimeError,
    Requirements | ConnectionStore.ConnectionStore | Binding.Binding
  >;
  readonly slots: number;
}
const attio = {
  ...fields,
  integration: "attio",
  display: {
    workspace: { id: "workspace", name: "Workspace", slug: "workspace" },
    keyHint: "hint",
    scopes: []
  }
} satisfies ConnectionStore.Connection;
const attioSnapshot = {
  version: 1,
  workspace: attio.display.workspace,
  objects: [],
  lists: [],
  scopes: [],
  excluded: []
} as const;
const posthog = {
  ...fields,
  integration: "posthog",
  display: { region: "us", projectId: 1, keyHint: "hint" }
} satisfies ConnectionStore.Connection;
const github = {
  ...fields,
  integration: "github",
  display: {
    installationId: 1,
    account: { id: 1, login: "account", type: "Organization" },
    repositories: []
  },
  suspendedAt: null
} satisfies ConnectionStore.Connection;
const notion = {
  ...fields,
  integration: "notion",
  display: {
    workspace: { id: "workspace", name: "Workspace" },
    botId: "bot",
    access: "write",
    keyHint: "hint"
  }
} satisfies ConnectionStore.Connection;
const cases: ReadonlyArray<Case> = [
  {
    name: "Notion",
    connection: notion,
    changed: { ...notion, display: { ...notion.display, botId: "replacement" } },
    published: Call.published(
      Notion.callDefinition,
      "listPeople",
      { connection: "connection" },
      Schema.decodeUnknownEffect(Notion.callDefinition.wire.operations.listPeople.input),
      () => new Runtime.InvalidRequest({})
    ),
    slots: 3,
    run: (target) =>
      Call.run(
        Notion.callDefinition,
        "listPeople",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(
      NotionSource.Source,
      (source) => (effect) =>
        source.withSlot("bot", 60_000)(effect).pipe(Effect.mapError(Notion.failure))
    )
  },
  {
    name: "Attio",
    published: Call.published(
      Attio.callDefinition,
      "listMembers",
      { connection: "connection" },
      Schema.decodeUnknownEffect(Attio.callDefinition.wire.operations.listMembers.input),
      () => new Runtime.InvalidRequest({})
    ),
    connection: attio,
    changed: {
      ...attio,
      display: { ...attio.display, workspace: { ...attio.display.workspace, id: "other" } }
    },
    slots: 4,
    run: (target) =>
      Call.run(
        Attio.callDefinition,
        "listMembers",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(AttioSource.Source, (source) => source.withSlot("workspace", 60_000))
  },
  {
    name: "PostHog",
    published: Call.published(
      PostHog.callDefinition,
      "query",
      {
        connection: "connection",
        name: "count",
        query: "SELECT 1",
        shape: { count: { kind: "integer" } }
      },
      Schema.decodeUnknownEffect(PostHog.callDefinition.wire.operations.query.input),
      () => new Runtime.InvalidRequest({})
    ),
    connection: posthog,
    changed: { ...posthog, display: { ...posthog.display, region: "eu" } },
    slots: 3,
    run: (target) =>
      Call.run(
        PostHog.callDefinition,
        "query",
        target,
        { name: "count", query: "SELECT 1", shape: { count: { kind: "integer" } } },
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(PostHogSource.Source, (source) => source.withSlot("us:1", 60_000))
  },
  {
    name: "GitHub",
    published: Call.published(
      Github.callDefinition,
      "listRepos",
      { connection: "connection" },
      Schema.decodeUnknownEffect(Github.callDefinition.wire.operations.listRepos.input),
      () => new Runtime.InvalidRequest({})
    ),
    connection: github,
    changed: { ...github, display: { ...github.display, installationId: 2 } },
    slots: 4,
    run: (target) =>
      Call.run(
        Github.callDefinition,
        "listRepos",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(GithubSource.Source, (source) => source.withSlot("1", 60_000))
  }
];
it.layer(services)("shared read admission", (it) => {
  it.effect("GitHub refuses a cooldown before the wait, and again once the call is admitted", () =>
    Effect.gen(function* () {
      const source = yield* GithubSource.Source;
      let slotAttempts = 0;
      let queued = yield* Deferred.make<void>();
      const access = yield* GithubAccess.make.pipe(
        Effect.provideService(
          GithubSource.Source,
          GithubSource.Source.of({
            ...source,
            withSlot:
              (place, deadline) =>
              <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.gen(function* () {
                  slotAttempts++;
                  yield* Deferred.succeed(queued, undefined);
                  return yield* source.withSlot(place, deadline)(effect);
                })
          })
        )
      );
      const base = yield* ConnectionStore.ConnectionStore.pipe(
        Effect.provide(ConnectionStoreDev.layer())
      );
      let paused = false;
      let decrypts = 0;
      const sent = sends;
      /** A call to its own installation, with `whileQueued` run once it waits behind a full gate. */
      const call = (installationId: number, whileQueued?: Effect.Effect<void>) =>
        Effect.gen(function* () {
          paused = false;
          decrypts = 0;
          const connection = {
            ...github,
            display: { ...github.display, installationId }
          } satisfies ConnectionStore.Connection;
          const store = ConnectionStore.ConnectionStore.of({
            ...base,
            get: () =>
              Effect.sync(() => ({
                ...connection,
                status: paused ? ("disconnected" as const) : ("connected" as const)
              })),
            poolCredentials: () =>
              Effect.suspend(() => {
                decrypts++;
                return Effect.fail(new ConnectionStore.ConnectionNotConnected({}));
              })
          });
          const run = Call.run(
            Github.callDefinition,
            "listRepos",
            {
              companyId: fields.companyId,
              connection: { id: fields.id, handle: fields.handle },
              deadline: 60_000,
              recheck: Effect.void
            },
            {},
            {
              companyId: fields.companyId,
              patchId: null,
              deadline: 60_000,
              door: "dev",
              alias: fields.handle
            }
          ).pipe(
            Effect.provideService(ConnectionStore.ConnectionStore, store),
            Effect.provideService(GithubAccess.Access, access),
            Effect.flip,
            Effect.map(Runtime.toFailure)
          );
          if (whileQueued === undefined) return yield* run;
          queued = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holding = [];
          for (let index = 0; index < registry["github.calls.concurrent"].default; index++) {
            const entered = yield* Deferred.make<void>();
            holding.push(
              yield* source
                .withSlot(
                  String(installationId),
                  60_000
                )(
                  Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                )
                .pipe(Effect.forkChild)
            );
            yield* Deferred.await(entered);
          }
          const waiting = yield* Effect.forkChild(run);
          yield* Deferred.await(queued);
          yield* whileQueued;
          yield* Deferred.succeed(release, undefined);
          yield* Effect.forEach(holding, Fiber.join);
          return yield* Fiber.join(waiting);
        });

      // Written before the call: refused before it waits for a slot.
      yield* access.cooldown(991, 60_000);
      const attempts = slotAttempts;
      assert.strictEqual((yield* call(991)).code, "source_rate_limited");
      assert.strictEqual(slotAttempts, attempts);

      // Written while the call waited: refused once it is admitted, before its key is opened.
      assert.strictEqual(
        (yield* call(992, access.cooldown(992, 60_000))).code,
        "source_rate_limited"
      );
      assert.strictEqual(decrypts, 0);

      // Paused while it waited, under a cooldown written meanwhile: the pause is what it hears.
      const refused = yield* call(
        993,
        access.cooldown(993, 60_000).pipe(
          Effect.andThen(
            Effect.sync(() => {
              paused = true;
            })
          )
        )
      );
      assert.strictEqual(refused.code, "access_denied");
      assert.deepInclude(refused.details, { reason: "connection_paused" });
      assert.strictEqual(decrypts, 0);
      assert.strictEqual(sends, sent);
    })
  );

  it.effect("an Attio call whose deadline passed while it was admitted opens no key", () =>
    Effect.gen(function* () {
      const base = yield* ConnectionStore.ConnectionStore.pipe(
        Effect.provide(ConnectionStoreDev.layer())
      );
      let decrypts = 0;
      const sent = sends;
      const store = ConnectionStore.ConnectionStore.of({
        ...base,
        get: () => Effect.succeed(attio),
        snapshot: () => Effect.succeed({ integration: "attio", snapshot: attioSnapshot }),
        poolCredentials: () =>
          Effect.suspend(() => {
            decrypts++;
            return Effect.fail(new ConnectionStore.ConnectionNotConnected({}));
          })
      });
      const deadline = (yield* Clock.currentTimeMillis) + 10_000;
      const failure = yield* Call.run(
        Attio.callDefinition,
        "listMembers",
        {
          companyId: fields.companyId,
          connection: { id: fields.id, handle: fields.handle, revision: 1 },
          deadline,
          // The caller's check outlasts what was left of the deadline.
          recheck: TestClock.adjust("11 seconds")
        },
        {},
        { companyId: fields.companyId, patchId: null, deadline, door: "dev", alias: fields.handle }
      ).pipe(
        Effect.provideService(ConnectionStore.ConnectionStore, store),
        Effect.flip,
        Effect.map(Runtime.toFailure)
      );
      assert.strictEqual(failure.code, "timeout");
      assert.strictEqual(decrypts, 0);
      assert.strictEqual(sends, sent);
    })
  );

  it.effect("a snapshot revision the connection never had isn't a removed connection", () =>
    Effect.gen(function* () {
      const base = yield* ConnectionStore.ConnectionStore.pipe(
        Effect.provide(ConnectionStoreDev.layer())
      );
      const store = ConnectionStore.ConnectionStore.of({
        ...base,
        get: () => Effect.succeed(attio),
        snapshot: (companyId, id, revision) =>
          Effect.fail(
            new ConnectionStore.ConnectionNotFound({ companyId, lookup: { id, revision } })
          )
      });
      const failure = yield* Call.run(
        Attio.callDefinition,
        "listMembers",
        {
          companyId: fields.companyId,
          connection: { id: fields.id, handle: fields.handle, revision: 7 },
          deadline: 60_000,
          recheck: Effect.void
        },
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: 60_000,
          door: "dev",
          alias: fields.handle
        }
      ).pipe(
        Effect.provideService(ConnectionStore.ConnectionStore, store),
        Effect.flip,
        Effect.map(Runtime.toFailure)
      );
      assert.strictEqual(failure.code, "access_denied");
      assert.isUndefined(failure.details?.reason);
      assert.include(failure.error, "has no snapshot at the revision this repo was generated from");
    })
  );

  for (const provider of cases) {
    for (const door of ["dev", "published"] as const) {
      it.effect(
        `${provider.name} ${door}: queued refusals send nothing and open no credentials`,
        () =>
          Effect.gen(function* () {
            for (const changed of [
              "paused",
              "removed",
              "owner",
              "viewer",
              "target",
              "handle"
            ] as const) {
              let current: ConnectionStore.Connection = provider.connection;
              let decrypts = 0;
              const beforeSends = sends;
              let removed = false;
              let owner = true;
              let viewer = true;
              const loaded = yield* Deferred.make<void>();
              const base = yield* ConnectionStore.ConnectionStore.pipe(
                Effect.provide(ConnectionStoreDev.layer())
              );
              const store = ConnectionStore.ConnectionStore.of({
                ...base,
                ownerCanUse: () => Effect.suspend(() => Effect.succeed(owner)),
                get: () =>
                  Effect.suspend(() =>
                    removed
                      ? Effect.fail(
                          new ConnectionStore.ConnectionNotFound({
                            companyId: fields.companyId,
                            lookup: { id: fields.id }
                          })
                        )
                      : Deferred.succeed(loaded, undefined).pipe(Effect.as(current))
                  ),
                snapshot: () =>
                  provider.name === "Notion"
                    ? Effect.succeed({
                        integration: "notion" as const,
                        snapshot: {
                          workspace: notion.display.workspace,
                          botId: "bot",
                          access: "write" as const,
                          dataSources: [],
                          exclusions: []
                        }
                      })
                    : Effect.succeed({ integration: "attio", snapshot: attioSnapshot }),
                poolCredentials: () =>
                  Effect.suspend(() => {
                    decrypts++;
                    return Effect.fail(new ConnectionStore.ConnectionNotConnected({}));
                  })
              });
              const slot = yield* provider.slot;
              const release = yield* Deferred.make<void>();
              const full = yield* Deferred.make<void>();
              let count = 0;
              const holding = yield* Effect.forEach(Array.from({ length: provider.slots }), () =>
                slot(
                  Effect.gen(function* () {
                    count++;
                    if (count === provider.slots) yield* Deferred.succeed(full, undefined);
                    yield* Deferred.await(release);
                  })
                ).pipe(Effect.forkChild)
              );
              yield* Deferred.await(full);
              const viewerIdentity = {
                user: { id: "usr_admission", email: "member@example.test", name: "Member" },
                company: { id: fields.companyId, handle: "admission", name: "Admission" },
                admin: false
              };
              const publishedBinding = Binding.Binding.of({
                companyId: fields.companyId,
                patchId: "admissionpatch",
                versionId: "ver_admission",
                wireVersion: WIRE_VERSION,
                scope: "company",
                correlationId: "admission",
                identity: viewerIdentity,
                principal: { userId: "usr_admission" },
                deadline: 60_000,
                reauthorize: Effect.suspend(() =>
                  viewer
                    ? Effect.succeed(viewerIdentity)
                    : Effect.fail(new Runtime.AccessDenied({}))
                ),
                manifest: {
                  manifestVersion: 1,
                  release: CURRENT_RELEASE,
                  tier: 2,
                  tables: {},
                  files: {},
                  uses: {
                    connection: {
                      kind: provider.connection.integration as
                        "attio" | "posthog" | "github" | "notion",
                      id: fields.id,
                      handle: fields.handle,
                      revision: 1
                    }
                  }
                }
              });
              const run = provider.run({
                companyId: fields.companyId,
                connection: { id: fields.id, handle: fields.handle, revision: 1 },
                deadline: 60_000,
                recheck: Effect.suspend<void, Runtime.AccessDenied | Access.OwnerCannotUse, never>(
                  () =>
                    !viewer
                      ? Effect.fail(new Runtime.AccessDenied({}))
                      : !owner
                        ? Effect.fail(
                            new Access.OwnerCannotUse({
                              label: provider.name,
                              alias: fields.handle,
                              door: "dev"
                            })
                          )
                        : Effect.void
                )
              });
              const waiting = yield* (
                door === "dev"
                  ? run
                  : provider.published.pipe(
                      Effect.provideService(Binding.Binding, publishedBinding)
                    )
              ).pipe(
                Effect.provideService(ConnectionStore.ConnectionStore, store),
                Effect.result,
                Effect.forkChild
              );
              yield* Deferred.await(loaded);
              assert.strictEqual(decrypts, 0);
              if (changed === "paused") current = { ...current, status: "disconnected" };
              if (changed === "removed") removed = true;
              if (changed === "owner") owner = false;
              if (changed === "viewer") viewer = false;
              if (changed === "target") current = provider.changed;
              if (changed === "handle") current = { ...current, handle: "replacement" };
              yield* Deferred.succeed(release, undefined);
              yield* Effect.forEach(holding, Fiber.join);
              const result = yield* Fiber.join(waiting);
              assert.strictEqual(result._tag, "Failure", changed);
              if (result._tag !== "Failure") return;
              const failure = Runtime.toFailure(result.failure);
              assert.strictEqual(
                failure.code,
                changed === "target" ? "source_unavailable" : "access_denied",
                changed
              );
              if (changed !== "viewer")
                assert.deepInclude(failure.details, {
                  reason:
                    changed === "paused"
                      ? "connection_paused"
                      : changed === "owner"
                        ? "owner_cannot_use"
                        : changed === "target"
                          ? "connection_changed"
                          : "connection_removed"
                });
              assert.strictEqual(decrypts, 0, changed);
              assert.strictEqual(sends, beforeSends, changed);
            }
          })
      );
    }
  }
});
